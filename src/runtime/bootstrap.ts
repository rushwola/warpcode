import { loadConfig } from "../config/loader.js";
import { resolveModelRef } from "../config/model-ref.js";
import { getApiKey } from "../config/auth/store.js";
import type { ResolvedModel } from "../config/types.js";
import { createWorkspace } from "../workspace/workspace.js";
import { PermissionGate } from "../permissions/gate.js";
import { WarpcodeError } from "../utils/errors.js";
import { ReadTracker } from "../tools/read-tracker.js";
import { ToolRegistry } from "../tools/registry.js";
import { readFileTool } from "../tools/read-file.js";
import { listFilesTool } from "../tools/list-files.js";
import { globTool } from "../tools/glob.js";
import { grepTool } from "../tools/grep.js";
import { createEditFileTool } from "../tools/edit-file.js";
import { createWriteFileTool } from "../tools/write-file.js";
import { createBashTool } from "../tools/bash.js";
import { webFetchTool } from "../tools/web-fetch.js";
import { createWebSearchTool } from "../tools/web-search.js";
import { createSearchProvider } from "../web/search-provider-factory.js";
import { updateTodoTool } from "../working-memory/todo/tool.js";
import { writeMemoryTool } from "../tools/write-memory.js";
import { createSkillTool } from "../tools/skill-tool.js";
import { createSubagentTool } from "../tools/subagent-tool.js";
import { createEnterPlanModeTool } from "../tools/enter-plan-mode.js";
import { createExitPlanModeTool } from "../tools/exit-plan-mode.js";
import { SkillRegistry } from "../memory/skills/registry.js";
import { registerAllBundledSkills } from "../memory/skills/bundled/registry.js";
import { discoverProjectSkills } from "../memory/skills/project/discover.js";
import type { GhCliCapabilities } from "../tools/gh-detect.js";
import { HookRegistry } from "../hooks/registry.js";
import { HookExecutor } from "../hooks/executor.js";
import { loadHooksConfig } from "../hooks/config.js";
import { McpRegistry, type McpAttachment } from "../mcp/registry.js";
import type { OAuthHostServices } from "../mcp/oauth/host-services.js";
import { createLspService, type LspService, type LspAttachment } from "./lsp.js";
import { createProjectNavigationService, type ProjectNavigationService } from "./project-navigation.js";
import { createReferenceNavigationService, type ReferenceNavigationService } from "./reference-navigation.js";
import type { ProjectOverview } from "../project-index/overview/types.js";
import type { LspController } from "../lsp/controller.js";
import type { FileWrittenHandler } from "../tools/types.js";

/**
 * 应用启动依赖。
 *
 * 这是所有会话共用的基础设施，不绑定到特定 session。
 * 由 bootstrap 层（runtime 内部）负责创建，session 层和 runtime 层负责使用。
 */
/**
 * Agent 运行所需的全部核心依赖集合。
 *
 * 这是整个应用的"依赖图谱"，在 bootstrap 阶段一次性创建完成，
 * 然后向下传递给所有业务用例（会话管理、agent loop 等）。
 *
 * 设计原则：
 * 1. 所有依赖在入口处一次性组装，避免分散在各处创建
 * 2. 依赖只创建一次，全局复用，减少重复初始化
 * 3. 类型层面完整描述 Agent 运行需要什么能力，一目了然
 *
 * 分层说明（v0.11.5 后）：
 * ┌─────────────────────────────────────────────────────────────────┐
 * │  cli 层（main.ts/repl.ts）                                       │
 * │  只做用户交互，通过 runtime 层间接使用依赖                        │
 * └───────────────────────┬─────────────────────────────────────────┘
 *                         ↓ 调用 createRuntime()
 * ┌─────────────────────────────────────────────────────────────────┐
 * │  runtime/bootstrap.ts（本文件）                                  │
 * │  ┌───────────────────────────────────────────────────────────┐  │
 * │  │  本类型定义的就是这里组装的所有依赖                       │  │
 * │  │  env / provider / workspace / tools / toolExecutor        │  │
 * │  └───────────────────────────────────────────────────────────┘  │
 * └───────────────────────┬─────────────────────────────────────────┘
 *                         ↓ 传递
 * ┌─────────────────────────────────────────────────────────────────┐
 * │  session/manager.ts                                             │
 * │  使用依赖执行业务用例：新建会话 / 恢复会话                      │
 * └─────────────────────────────────────────────────────────────────┘
 */
export type AppDependencies = {
  /**
   * v0.21：合并解析后的完整运行时配置（catalog→全局 jsonc→项目 jsonc→env）。
   * 内核模块和入口层都只消费这个只读结构，不再各自读 process.env。
   * 启动时冻结，不热重载；写配置走 runtime/config facade，落盘后重启生效。
   */
  config: import("../config/types.js").ResolvedConfig;

  /**
   * v0.21：主 Agent 解析后的模型绑定（已实例化的 provider + 上游 model id + context window）。
   *
   * agent-runtime 用它驱动主 ReAct 循环；session metadata 记录 providerId/upstreamModelId。
   * 解析在 bootstrap 完成，agent loop 不再接触 env.model 字符串或自行查 provider。
   */
  mainModel: ResolvedModel;

  /**
   * v0.21：只读子 Agent 解析后的模型绑定。
   *
   * 来自 config.agents.subagent.model；缺省时继承主 Agent 的模型（同 provider + 同 model）。
   * 这是 v0.15 AgentConfig 薄抽象的首次真正兑现：主/子 agent 共用 runAgent 但可绑不同模型。
   */
  subagentModel: ResolvedModel;

  /**
   * 工作区根目录上下文。
   * 所有文件操作都通过 workspace 进行，提供路径安全检查和边界限制。
   * 防止工具访问工作区之外的文件。
   */
  workspace: ReturnType<typeof createWorkspace>;

  /**
   * 工具注册表。
   * 管理所有可用工具的定义（read_file / edit_file / bash / ...），
   * 负责把工具描述交给模型，以及根据工具名查找具体实现。
   */
  tools: ToolRegistry;

  /**
   * 工具执行器。
   * 统一工具调用入口：权限检查 → prepare 阶段 → commit 阶段 → 结果包装。
   * 所有副作用操作都经过这里，是权限控制的关键节点。
   */
  toolExecutor: import("../tools/executor.js").ToolExecutor;

  /**
   * 工具业务上下文。
   * 这是 Tool 执行业务逻辑时需要的"领域知识"，区别于纯粹的执行控制。
   * 在工具调用时向下传递给具体工具的 prepare/run 方法。
   */
  toolBusinessContext: {
    /** 工作区上下文，供工具读取/写入文件时使用 */
    workspace: ReturnType<typeof createWorkspace>;
    /** 读取追踪器，用于 edit_file 等写入工具做脏读检查 */
    readTracker: ReadTracker;
    /**
     * v1.2：项目文件索引的窄查询接口（find_file 工具用）。
     * projectIndex 功能关闭时为 undefined（工具也不注册）。
     */
    projectIndex?: import("../tools/types.js").ProjectIndexSearcher;
  };

  /**
   * v0.10 Git Workflow：运行时检测到的宿主环境能力。
   *
   * 例如 gh CLI 是否可用、是否已认证——bash 工具的 description 会根据这些能力
   * 动态拼接（有 gh 且已认证才教 gh pr create 流程）。其他工具/模块也可以通过
   * 这个字段感知环境能力。
   */
  capabilities: {
    ghCli: GhCliCapabilities;
  };

  /**
   * v0.11：加载到的项目指令。
   *
   * bootstrap 阶段一次性加载完毕，整个会话复用，不支持中途热更新。
   * null 表示没有加载到任何指令文件。
   *
   * 为什么放在 AppDependencies 而不是 RunningSession：指令文件是"启动时的项目环境"，
   * 不是"会话内状态"，跨 resume 也应该是同一份（不会因为 resume 而重新读取磁盘）。
   */
  projectInstructions: import("../memory/instructions/types.js").LoadedProjectInstructions | null;

  /**
   * v0.12：启动时加载的项目本地经验记忆。
   *
   * 只加载 `<workspace>/.warpcode/memory/`，会话期间不热重载。
   * null 表示禁用或没有合法记忆文件。
   */
  memory: import("../memory/episodic/types.js").LoadedMemory | null;

  /**
   * v0.13：可用技能及当前 runtime 的活跃技能状态。
   *
   * 注册表由 skill tool 和 AgentRuntime 共享；工具只改变注册表并返回 metadata，
   * Runtime 在边界上据此重建 system prompt 和发 UI 事件。
   */
  skillRegistry: SkillRegistry;

  /** v0.14：启动时加载的项目 Hook 注册表。 */
  hookRegistry: HookRegistry;

  /** v0.14：受控执行 Hook 命令的执行器。 */
  hookExecutor: HookExecutor;

  /**
   * v1.0：MCP 常驻服务 + 本 runtime 对它的附件。
   *
   * 无 MCP server 配置时为 null，bootstrap 不注册 tool_search/resource 元工具、
   * 静态 prompt 不含 MCP 教育段。registry 是连接/目录的常驻所有者（VSCode 下跨 runtime
   * 复用），attachment 是本 runtime 向其 ToolRegistry 投影出的会话期句柄（close 时 detach）。
   * ownsService=true 表示 registry 由本 runtime 自建（CLI 路径），close 时需销毁。
   */
  mcp: {
    service: McpRegistry;
    attachment: McpAttachment;
    ownsService: boolean;
  } | null;

  /**
   * v1.1.1 LSP：常驻服务 + 本 runtime 对它的附件 + 所有权标记。
   *
   * 形态对齐 mcp：长生命周期 LspService（VSCode 宿主激活时创建并经 createRuntime 注入，
   * ownsService=false，close 只 detach 不销毁；CLI 路径自建自销，ownsService=true）。
   * service 是稳定句柄（不随配置写回替换），实现 LspController：`lsp` 工具与编辑诊断回调
   * 经 getManager() 惰性取当前 manager，reloadFromConfig 切换 manager / 总开关时工具与
   * priority=55 教育段由 attach 机制 live 地 register/unregister，无需重建 runtime。
   */
  lsp: {
    service: import("./lsp.js").LspService;
    attachment: import("./lsp.js").LspAttachment;
    ownsService: boolean;
  } | null;

  /**
   * v1.2 项目导航：常驻服务 + 本 runtime 对它的附件 + 所有权标记。
   *
   * 形态对齐 mcp/lsp：长生命周期 ProjectNavigationService（VSCode 宿主创建并经 createRuntime
   * 注入，ownsService=false，close 只 detach 不销毁；CLI 路径自建自销，ownsService=true）。
   * 服务承载三个能力——find_file 文件索引、project_overview 全貌、workspace 诊断动态段——
   * 按 features.projectIndex / projectOverview / lspDiagnostics 三个开关启停。设置页写回
   * jsonc 后宿主调 service.reloadFromConfig()，附件 live 地 register/unregister 对应工具
   * 并经 onToolsChanged 通知 runtime 重建静态 system prompt（与 LSP 同一套 attach 模型）。
   */
  projectNavigation: {
    service: ProjectNavigationService;
    attachment: import("./project-navigation.js").ProjectNavigationAttachment;
    ownsService: boolean;
  } | null;

  /**
   * v1.2.2 reference 跨项目常驻服务（attach 模型）。
   *
   * 形态对齐 projectNavigation：长生命周期 ReferenceNavigationService（VSCode 宿主激活时
   * 创建并经 createRuntime 注入；CLI 路径在 features.references=true 时自建自销）。
   * 服务承载三个职责：把 reference absDir 注入 workspace（@<ref>/path 解析）+ 注入 PermissionGate
   * 写硬 deny 白名单 + 构造 priority=70 静态 prompt 段。
   */
  referenceNavigation: {
    service: ReferenceNavigationService;
    attachment: import("./reference-navigation.js").ReferenceNavigationAttachment;
    ownsService: boolean;
  } | null;

  /**
   * v1.2：启动时构建静态 prompt 用的紧凑项目全貌（priority=60 段输入）。
   *
   * 只提供初始值；运行期全貌随文件变化，AgentRuntime 在每条 user turn 间隙用
   * fingerprint 检查刷新自己持有的副本（不修改本对象——组合根快照保持不可变）。
   */
  projectOverview: ProjectOverview | null;

  /**
   * v0.11：预构建的静态 System Prompt。
   *
   * 由 buildStaticSystemPrompt() 在 bootstrap 阶段一次性构建，包含身份、
   * 工具规则、todo 教育、project instructions 等所有静态段。
   * 整段会话不变，可以安全作为 prompt caching 前缀，runAgent 每轮直接复用。
   *
   * 为什么在 bootstrap 构建而不是 REPL：
   * - buildStaticSystemPrompt 的所有输入（tools、workspace.root、projectInstructions）
   *   在 bootstrap 阶段已全部就绪，没有理由推迟到 CLI 层构建
   * - bootstrap 是组合根，天然适合做"一次性静态资源组装"
   * - 避免 CLI 层承担 prompt 组装职责，保持 CLI 只管交互展示
   */
  staticSystemMessage: import("../llm/provider.js").LlmMessage;
};

/**
 * 创建应用启动依赖。
 *
 * 这是 CLI 和其他入口（如未来的 TUI/Web）共用的 bootstrap 逻辑。
 * 所有基础设施在这里创建，上层只关心使用，不关心创建细节。
 */
/**
 * 创建 Agent 运行所需的全部核心依赖。
 *
 * 这是整个应用的**组合根（Composition Root）**——所有基础设施在这里一次性创建完成，
 * 然后作为一个整体向下传递。上层业务代码不直接创建依赖，只消费已组装好的对象。
 *
 * 为什么要做"集中式依赖组装"：
 * 1. 单一真相来源：整个应用有哪些核心组件，看这一个函数就知道
 * 2. 避免分散初始化：不会出现 10 个文件各 new 一次 PermissionGate 的情况
 * 3. 方便测试：测试时可以替换整个 deps 对象，不需要逐个 mock
 * 4. 生命周期清晰：所有依赖随应用启动创建，随应用退出销毁
 *
 * 初始化顺序遵循"从底层到上层"：
 *   env → workspace → permission → capability detection → tools → toolExecutor
 *   （上层依赖下层的实例，下层不感知上层；capability detection 决定工具如何构造）
 */
export async function createAppDependencies(
  cwd: string = process.cwd(),
  /**
   * v1.0 MCP：宿主注入的 OAuth 服务（回调接收器 + 浏览器打开器）。
   * CLI 不传 → 默认本地 loopback HTTP + 系统浏览器；VSCode 注入 registerUriHandler 实现。
   */
  hostServices: OAuthHostServices = {},
  /**
   * v1.0 常驻 MCP：宿主（VSCode）已创建并启动的 McpRegistry。传入时复用它（不重连、
   * 不随本 runtime close 销毁），runtime 只 attach 自己的 ToolRegistry。
   * 不传（CLI 交互路径）则自建一个、本 runtime 拥有、close 时销毁。
   */
  sharedMcp?: McpRegistry,
  /**
   * v1.1.1 常驻 LSP：宿主（VSCode）已创建的 LspService（稳定句柄，跨 runtime 复用、
   * reloadFromConfig 时切换内部 manager 但 service 本身不变）。传入时复用，close 只 detach
   * 不 stop；不传（CLI 路径）则自建一个、本 runtime 拥有、close 时 stop。
   */
  sharedLspService?: import("./lsp.js").LspService,
  /**
   * v1.2 常驻项目导航：宿主（VSCode）已创建的 ProjectNavigationService（find_file 索引 +
   * project_overview + workspace 诊断注入器，跨 runtime 复用、按 flag 热切换）。传入时
   * 复用，close 只 detach；不传（CLI 路径）则在任一相关 flag 开启时自建、本 runtime 拥有。
   */
  sharedProjectNavigationService?: ProjectNavigationService,
  /**
   * v1.2.2 reference 跨项目：宿主（VSCode）已创建的 ReferenceNavigationService。传入时复用，
   * close 只 detach；不传则在 features.references=true 时自建、本 runtime 拥有。
   */
  sharedReferenceNavigationService?: ReferenceNavigationService,
): Promise<AppDependencies> {
  // ─── 第一步：加载配置 ─────────────────────────────────────────────
  // v0.21：loadConfig 合并 catalog→全局 jsonc→项目 jsonc→env 覆盖，产出冻结的
  // ResolvedConfig（含 provider registry、权限策略、feature 开关、runtime 调优）。
  // 内核其余部分统一消费 config，不再各自读 process.env。
  const config = loadConfig({ cwd });

  // 解析主 Agent 模型绑定。config.model 为空（首次启动、未配置模型）时给出明确引导：
  // 不回退读旧配置，也不合成默认模型——惰性失败，提示四条配置路径。
  // 注意：缺凭证错误在 resolveModelRef 内抛出（loader 只对未引用的缺凭证 provider 惰性跳过）。
  if (!config.model) {
    throw new WarpcodeError("No model configured.", {
      hint:
        'Run `warpcode config init`, create ".warpcode/warpcode.jsonc" with a "model" field,' +
        " set WARPCODE_MODEL, or configure a model in the VSCode settings page.",
    });
  }
  const mainModel = resolveModelRef(config.model, config, config.registry);

  // 子 Agent 模型：config.agents.subagent.model 缺省时继承主 Agent（同 provider + 同模型）。
  // 这是 v0.15 AgentConfig 薄抽象的首次兑现——主/子 agent 共用 runAgent 但可绑不同模型。
  const subagentRef = config.agents.subagent?.model;
  const subagentModel: ResolvedModel = subagentRef
    ? resolveModelRef(subagentRef, config, config.registry, "agents.subagent.model")
    : mainModel;

  // shell 偏好（config.runtime.shell，已合并 WARPCODE_SHELL 覆盖）必须在任何工具执行前
  // 初始化 provider 单例：bash 工具和 hook 执行器后续无参调用 getShellProvider() 拿到的就是它。
  const { getShellProvider } = await import("../shell/shell-provider-factory.js");
  getShellProvider(config.runtime.shell);

  // ─── 第二步：工作区与权限基础设施 ───────────────────────────────────
  // workspace 是文件系统的安全边界，所有文件操作都要经过它。
  // cwd 由 CLI 层（通过 --cwd 参数）传入，允许用户指定任意工作区根目录，
  // 方便在临时目录测试 agent 而不污染真实项目。
  const workspace = createWorkspace(cwd);

  // v0.21：权限策略来自 config.permissions（loader 已从 warpcode.jsonc 的 permissions 段
  // 解析为 PermissionPolicy），不再动态读取旧的 .warpcode/config.json。
  const permissionGate = new PermissionGate(config.permissions);

  // ReadTracker 追踪已读取过的文件内容，用于 edit_file 时做"脏读检查"
  // 防止模型基于过期的文件内容提出修改。每个会话一个实例。
  const readTracker = new ReadTracker();

  // ─── 第四步：运行时能力检测 ────────────────────────────────────────
  // v0.10 Git Workflow：检测宿主环境是否安装了 gh CLI、是否已认证。
  // 检测结果决定 bash 工具 description 里是否包含 gh pr create 指引。
  // gh 缺失不是错误——只是 PR 创建能力降级为"提示装 gh / 手动网页创建"。
  // 用动态 import 保持 bootstrap 对具体工具模块的单向依赖。
  const { detectGhCli } = await import("../tools/gh-detect.js");
  const ghCaps = await detectGhCli(workspace);

  // ─── 第五步：初始化技能注册表 ──────────────────────────────────────
  // 内置技能始终可用；项目技能只扫描工作区内 `.warpcode/skills/`，同名时覆盖内置。
  // 项目目录损坏不影响 agent 启动，失败时保留 bundled-only 能力。
  const skillRegistry = new SkillRegistry();
  registerAllBundledSkills(skillRegistry);
  try {
    const discovered = await discoverProjectSkills(workspace.root);
    for (const warning of discovered.warnings) console.warn(warning);
    for (const skill of discovered.skills) {
      const replacedBuiltIn = skillRegistry.find(skill.name)?.source === "built-in";
      skillRegistry.register(skill);
      if (replacedBuiltIn) {
        console.log(`[skills] Project skill overrides built-in: ${skill.name}`);
      }
    }
  } catch (err) {
    console.warn(`[skills] Failed to load project skills: ${(err as Error).message}`);
  }

  // ─── 第六步：注册工具 ────────────────────────────────────────────────
  // 工具注册表是"能力中心"：有哪些工具、每个工具的 schema 是什么、
  // 实际执行逻辑在哪里，全部在这里集中注册。
  const tools = new ToolRegistry();

  // 基础只读工具：默认总是启用
  tools.register(readFileTool);
  tools.register(listFilesTool);
  tools.register(globTool);
  tools.register(grepTool);

  // ─── LSP（v1.1.1）：常驻 service（attach 模型）+ 编辑后诊断的惰性注入 ───
  // service 是长生命周期稳定句柄（VSCode 宿主创建并跨 runtime 复用；CLI 路径自建）。
  // 它实现 LspController：lsp 工具与诊断回调经 getManager() 惰性取当前 manager，
  // reloadFromConfig 切换 manager 或总开关时，attach 机制 live 地 register/unregister
  // `lsp` 工具，无需重建 runtime。attach 必须在静态 system prompt 构建前完成
  // （priority=55 的 LSP 教育段按 lsp 工具是否存在开关）。
  // v1.2：文件写入后同步失效 workspace 诊断注入器的已投递缓存。声明在前是因为 onFileWritten
  // 闭包（LSP 分支内）需要引用它，而导航服务在本块之后才创建。
  let navServiceForWrites: ProjectNavigationService | null = null;

  let lsp: AppDependencies["lsp"] = null;
  if (sharedLspService || config.features.lsp) {
    let service: LspService;
    let ownsService: boolean;
    if (sharedLspService) {
      // 宿主（VSCode）已创建常驻服务：直接复用，进程跨 runtime/会话共享，close 只 detach。
      service = sharedLspService;
      ownsService = false;
    } else {
      // CLI 交互路径：按 resolved 配置自建、本 runtime 拥有、close 时 stop。
      // start() 必须在 attach() 之前 await 完成：attach 按当前 enabled/manager 决定是否注册
      // `lsp` 工具（进而决定静态 prompt 是否含 priority=55 教育段）。start 只构造 manager
      // （读配置建路由表，不 spawn），成本极低，故同步等待；不同于 MCP 的 fire-and-forget
      // （MCP attach 不依赖连接状态，元工具立即注册，server 工具异步填充）。
      service = createLspService(cwd);
      ownsService = true;
      try {
        await service.start();
      } catch (err) {
        console.warn(`[lsp] service start failed: ${(err as Error).message}`);
      }
    }

    // 编辑/写入落盘后的副作用：经 controller 惰性取当前 manager，同步文件给能处理它的
    // language server，race-to-unblock 等待 push/pull 诊断（5s 兜底），把 error 格式化成
    // <diagnostics> 块追加到工具结果。总开关关闭时 getManager() 返回 null → 无诊断，
    // 与"无 LSP"行为一致。回调内部吞错，绝不拖垮编辑。
    const onFileWritten: FileWrittenHandler = async (file, ctx) => {
      // v1.2：让 workspace 诊断注入器跳过节流、下轮重新评估该文件（修复后错误消失/重现
      // 都会反映到下一轮 <workspace_diagnostics> 段）。路径归一化为 POSIX 相对形式。
      navServiceForWrites?.invalidateDiagnostics(file.path.replace(/\\/gu, "/"));
      const manager = service.getManager();
      if (!manager) return undefined;
      // workspace.writeFile 返回 workspace 相对路径；LSP manager 需要绝对路径
      // （root 发现、pathToFileURL 都基于绝对路径），这里统一解析。
      const absPath = ctx.workspace.resolvePath(file.path);
      return manager.reportAfterWrite(absPath, file.content, ctx.signal);
    };

    // 文件写入工具：需要权限门控（prepare 阶段生成预览）。工厂注入 LSP 诊断回调。
    tools.register(createEditFileTool({ onFileWritten }));
    tools.register(createWriteFileTool({ onFileWritten }));

    // 把 `lsp` 聚合工具投影进本 runtime 的 ToolRegistry（开启时当场注册，关闭时不注册）。
    // onEnabledChanged 回调由 AgentRuntime 构造后经 attachment.setListeners 挂上。
    const attachment = service.attach(tools);
    lsp = { service, attachment, ownsService };
  } else {
    // LSP 关闭且无宿主服务：edit/write 走无回调工厂（不注入诊断）。
    tools.register(createEditFileTool());
    tools.register(createWriteFileTool());
  }

  // ─── v1.2：项目导航常驻服务（attach 模型）────────────────────────────
  // 三个能力（find_file 索引 / project_overview / workspace 诊断段）由 ProjectNavigationService
  // 统一管理：按 features.projectIndex / projectOverview / lspDiagnostics 开关启停子服务并
  // 投影工具。形态对齐 mcp/lsp——宿主注入时复用、close 只 detach；CLI 路径自建自销。
  // 必须在静态 system prompt 构建前 attach 并算好 compact 全貌（priority=60 段输入）。
  let projectNavigation: AppDependencies["projectNavigation"] = null;
  let projectOverview: ProjectOverview | null = null;
  if (
    sharedProjectNavigationService ||
    config.features.projectIndex ||
    config.features.projectOverview ||
    config.features.lspDiagnostics
  ) {
    let service: ProjectNavigationService;
    let ownsService: boolean;
    if (sharedProjectNavigationService) {
      // 宿主（VSCode）已创建常驻服务：直接复用，close 只 detach。
      service = sharedProjectNavigationService;
      ownsService = false;
    } else {
      // CLI 交互路径：按 resolved 配置自建、本 runtime 拥有、close 时 stop。
      service = createProjectNavigationService(cwd);
      ownsService = true;
    }
    try {
      // start 内部 await 索引首批可查询（不 await done，渐进构建在后台继续）。
      await service.start();
    } catch (err) {
      console.warn(`[project-navigation] service start failed: ${(err as Error).message}`);
    }
    // lsp_diagnostics 工具需要 LspController；LSP 总开关关闭或无宿主服务时传一个恒空
    // controller（工具可注册但报"已禁用"，与 lsp 工具行为一致）。
    const lspController: LspController = lsp ? lsp.service : { getManager: () => null };
    const attachment = service.attach(tools, lspController);
    projectNavigation = { service, attachment, ownsService };
    navServiceForWrites = service;

    // 启动时构建一次紧凑全貌，作为静态 prompt 的 priority=60 段输入（500ms 内完成）。
    const overview = service.getOverview();
    if (overview) {
      projectOverview = await overview.getOverview({ compact: true, timeoutMs: 2000 }).catch(() => null);
    }
  }

  // ─── v1.2.2 reference 跨项目（attach 模型）─────────────────────────────
  // 形态对齐 ProjectNavigationService：长生命周期、cross-runtime 复用。
  // features.references 关闭且无宿主服务 → 跳过整个块（不影响 v1.2.1 行为）。
  // 不注册新工具（复用既有 read_file/edit_file/write_file/grep/list_files/glob）；
  // attach() 把 reference roots 注入 workspace（让 @<ref>/path 解析生效）+ 注入 PermissionGate。
  let referenceNavigation: AppDependencies["referenceNavigation"] = null;
  if (sharedReferenceNavigationService || config.features.references) {
    let service: ReferenceNavigationService;
    let ownsService: boolean;
    if (sharedReferenceNavigationService) {
      service = sharedReferenceNavigationService;
      ownsService = false;
    } else {
      service = createReferenceNavigationService(config.references, {
        cwd,
        shellPreference: config.runtime.shell,
      });
      ownsService = true;
    }
    try {
      // start 内部 await 物化全部 reference（单失败不阻塞）
      await service.start();
    } catch (err) {
      console.warn(`[reference-nav] service start failed: ${(err as Error).message}`);
    }
    const attachment = service.attach(
      workspace,
      permissionGate,
      lsp?.service,
      // PR-4：把 ProjectIndexService 暴露给 reference attach，让 find_file 跨 reference 搜
      projectNavigation?.service.getProjectIndex?.() ?? undefined,
    );
    referenceNavigation = { service, attachment, ownsService };
  }

  // v0.12 Auto-Memory：只有未禁用时才把 write_memory 暴露给模型。
  // write_memory 是 two-phase 写入工具，权限门会强制用户确认。
  // v0.21：开关来自 config.features.memory，不再直读 process.env。
  if (config.features.memory) {
    tools.register(writeMemoryTool);
  }

  // v0.13 Skills：只在确实存在可用技能时暴露模型工具。
  // 模型触发的加载改变后续行为，因此工具按非只读动作走现有权限确认。
  if (skillRegistry.list().length > 0) {
    tools.register(createSkillTool(skillRegistry));
    // v0.20 Skill Packages：附属资源不设独立工具。manifest 在 discover 阶段构建，
    // 激活技能后 priority=300 段列出 "Available resources" 清单（完整 workspace 相对路径），
    // 模型按需用 read_file 读取（read_file 走 workspace 层 resolveSafePath，能读 .warpcode/ 下文件，
    // 不受目录遍历忽略列表影响）；脚本经 bash + PermissionGate 执行。
  }

  // 命令执行工具：风险最高，有独立的 bash-risk 分类器做二级拦截。
  // v0.10 改为工厂函数，根据 gh 能力检测结果动态构建 description。
  tools.register(createBashTool({ ghCli: ghCaps.available, ghAuthenticated: ghCaps.authenticated }));

  // ─── 第六步：Todo 任务状态追踪工具 ──────────────────────────────────
  // v0.9 新增：update_todo 是 harness 内部状态工具（只修改内存），不涉及文件/网络。
  // v0.21：开关来自 config.features.todo。
  if (config.features.todo) {
    tools.register(updateTodoTool);
  }

  // ─── v0.16.1 Plan Mode：只读规划工具 ────────────────────────────────
  // enter_plan_mode 切到 plan（只读），exit_plan_mode 提交计划经用户批准后退出。
  // 两个工具通过闭包共享同一个 permissionGate；exit 读取 sessionState.todos 展示步骤。
  // 始终注册：即使禁用 todo，模型仍可用 plan 文本提交计划（步骤列表为空）。
  tools.register(createEnterPlanModeTool(permissionGate));
  tools.register(createExitPlanModeTool(permissionGate));

  // ─── 第七步：网络工具按需注册 ─────────────────────────────────────────
  // 设计决策：默认不启用网络能力，用户必须显式配置 webSearch 段。
  // 这是安全默认：开箱即用的 Agent 不应该自动联网。
  // v0.21：配置来自 config.webSearch；搜索 key 按 credentialRef（缺省=provider 名）
  // 从 auth.json / WARPCODE_API_KEY_<ID> 解析，不写在 jsonc 里。
  if (config.features.webSearch && config.webSearch) {
    const credentialId = config.webSearch.credentialRef ?? config.webSearch.provider;
    const apiKey = getApiKey(credentialId)
      ?? process.env[`WARPCODE_API_KEY_${credentialId.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`]?.trim();
    if (!apiKey) {
      // 配了 webSearch 但没 key：不阻止启动，给出可读 warn（搜索工具不注册，与惰性失败一致）。
      console.warn(
        `[config] webSearch enabled but no credential for "${credentialId}".` +
        ` Set it via \`warpcode config set-key ${credentialId}\` or WARPCODE_API_KEY_${credentialId.toUpperCase()}.`,
      );
    } else {
      const searchProvider = createSearchProvider({
        provider: config.webSearch.provider,
        apiKey,
        baseUrl: config.webSearch.baseURL,
      });
      tools.register(createWebSearchTool(searchProvider));
      tools.register(webFetchTool);
    }
  }

  // ─── 第八步：注册只读子 Agent 工具 ─────────────────────────────────────
  // 必须在其他工具完成注册后、主 ToolExecutor 和静态 system prompt 构建前注册：
  // - 工具工厂只捕获 subagentModel（provider + 上游 model id）/workspace/父 ToolRegistry
  //   这组窄依赖，不引用尚未完成的 AppDependencies，也不依赖主 ToolExecutor；
  // - 子 Agent 每次运行时从固定白名单复制四个文件工具，因此父 registry 中包含
  //   run_subagent 本身也不会形成递归能力。
  tools.register(createSubagentTool({
    provider: subagentModel.provider,
    model: subagentModel.upstreamModelId,
    // 透传已解析的 contextWindow，避免子 agent 用上游 id 反查按别名建键的映射而回退到 128K。
    contextWindow: subagentModel.contextWindow,
    // 透传输出上限，子 agent 同样受 model.limit.output 约束。
    maxOutputTokens: subagentModel.maxOutputTokens,
    parentTools: tools,
    workspace,
  }));

  // ─── 第八点五步：MCP 常驻服务 + 本 runtime 附件（v1.0）──────────────────
  // McpRegistry 是连接/工具目录的常驻所有者：VSCode 下宿主在激活时建好并 start()，
  // 跨 runtime/会话复用（不重连）；CLI 交互路径这里自建一个、本 runtime 拥有。
  // attach(tools) 会注册三个元工具（tool_search + resource 列/读）、把已连接工具从缓存
  // 投影进本 runtime 的 ToolRegistry。必须在静态 system prompt 构建之前
  // （priority=52 教育段按 tool_search 是否存在开关）。无 server 配置时不启用。
  let mcp: AppDependencies["mcp"] = null;
  const mcpServerEntries = Object.entries(config.mcp.servers);
  if (mcpServerEntries.length > 0) {
    let service: McpRegistry;
    let ownsService: boolean;
    if (sharedMcp) {
      // 宿主（VSCode）已创建并启动常驻服务：直接复用，不在本 runtime 销毁。
      service = sharedMcp;
      ownsService = false;
    } else {
      // CLI 交互路径：自建、自启、自闭。
      service = new McpRegistry(
        workspace,
        config.mcp.runtime,
        config.mcp.servers,
        undefined,
        hostServices,
      );
      ownsService = true;
      void service.start().catch((err) => {
        console.warn(`[mcp] registry start failed: ${(err as Error).message}`);
      });
    }
    const attachment = service.attach(tools);
    mcp = { service, attachment, ownsService };
  }

  // ─── 第九步：组装工具执行器 ──────────────────────────────────────────
  // ToolExecutor 是工具系统的"运行时"：它拿到 tool call → 查注册表 →
  // 过权限门 → 执行 prepare → 可能要用户确认 → 执行 commit → 返回结果。
  //
  // 为什么用动态 import：ToolExecutor 导入了很多 tool 相关的模块，
  // 如果顶层直接 import，可能形成循环依赖链。
  const { ToolExecutor } = await import("../tools/executor.js");
  const toolExecutor = new ToolExecutor(tools, permissionGate);

  // ─── 第九步：加载项目指令 ─────────────────────────────────────────
  // v0.11 新增：在工具注册完成后、ToolExecutor 创建后，加载项目指令文件。
  // 加载失败（IO 错误、权限问题）不阻塞启动，返回 null + console.warn。
  // 指令文件是增强体验的，不是核心功能——读取失败应该 fallback 到"无指令"模式。
  let projectInstructions: import("../memory/instructions/types.js").LoadedProjectInstructions | null = null;
  try {
    const { loadProjectInstructions } = await import("../memory/instructions/load.js");
    // v0.21：projectInstructions 开关来自 config.features.projectInstructions。
    projectInstructions = await loadProjectInstructions(workspace.root, {
      disabled: !config.features.projectInstructions,
    });
  } catch (err) {
    console.warn(
      `[instructions] Failed to load project instructions: ${(err as Error).message}`,
    );
  }

  // ─── 第十步：加载经验记忆 ─────────────────────────────────────────
  // v0.12：只扫描项目本地 `.warpcode/memory/`，启动时加载一次。
  // 加载失败不阻塞 agent 启动，回退到无记忆模式。v0.21：开关来自 config.features.memory。
  let memory: import("../memory/episodic/types.js").LoadedMemory | null = null;
  if (config.features.memory) {
    try {
      const { loadEpisodicMemory } = await import("../memory/episodic/load.js");
      memory = await loadEpisodicMemory(workspace.root, { enabled: true });
    } catch (err) {
      console.warn(`[memory] Failed to load: ${(err as Error).message}`);
    }
  }

  // ─── 第十一步：构建静态 System Prompt ────────────────────────────────
  // v0.11/v0.12：所有静态段输入（tools、workspace.root、projectInstructions、memory）
  // 在 bootstrap 阶段已全部就绪，在这里一次性构建，整段会话复用。
  // CLI/agent 层直接消费 staticSystemMessage，不需要自己调 buildStaticSystemPrompt。
  // shell provider 已在第一步按 config.runtime.shell 初始化，这里复用缓存实例。
  const shellProvider = getShellProvider();
  const { buildStaticSystemPrompt } = await import("../prompt/system-prompt.js");
  const staticSystemMessage = buildStaticSystemPrompt({
    tools,
    workspaceRoot: workspace.root,
    projectInstructions,
    memory,
    skills: skillRegistry.list(),
    activeSkill: null,
    shellType: shellProvider.type,
    // v1.2：项目全貌紧凑段（priority=60）。null 时 buildProjectOverviewSection 不注入。
    projectOverview,
    // v1.2.2：reference 列表段（priority=70）。null 时不注入。
    referencesSection: referenceNavigation?.service.buildPromptSection() ?? null,
  });

  // ─── 第十二步：加载并校验项目 Hook ────────────────────────────────────
  // Hook 配置可以执行任意命令，因此一旦文件存在就严格校验；信任确认由每个 AgentRuntime
  // 在首次用户 turn 前完成。配置只在启动时加载一次，保证当前 runtime 行为稳定可审计。
  // v0.21：hooks 开关来自 config.features.hooks（关闭时 loadHooksConfig 直接返回空配置）。
  const hooksConfig = await loadHooksConfig(workspace.root, { enabled: config.features.hooks });
  const hookRegistry = new HookRegistry();
  hookRegistry.loadFromConfig(hooksConfig);
  const hookExecutor = new HookExecutor(hookRegistry, workspace.root);

  // ─── 第十三步：返回完整的依赖图谱 ────────────────────────────────────
  // 所有基础设施组装完成，作为一个整体返回给上层使用。
  return {
    config,
    mainModel,
    subagentModel,
    workspace,
    tools,
    toolExecutor,
    toolBusinessContext: {
      workspace,
      readTracker,
      // v1.2：find_file 的窄查询接口；projectIndex 关闭时 undefined（工具也不注册）。
      projectIndex: projectNavigation?.service.getIndexSearcher(),
    },
    capabilities: {
      ghCli: ghCaps,
    },
    projectInstructions,
    memory,
    skillRegistry,
    hookRegistry,
    hookExecutor,
    mcp,
    lsp,
    projectNavigation,
    projectOverview,
    staticSystemMessage,
    referenceNavigation,
  };
}
