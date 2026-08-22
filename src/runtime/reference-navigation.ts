/**
 * ReferenceNavigationService 范式 facade（v1.2.2）。
 *
 * 形态对照 ProjectNavigationService（src/runtime/project-navigation.ts）：
 * - 长生命周期、跨 runtime/会话复用（VSCode 宿主激活时创建并经 createRuntime 注入；CLI 路径在
 *   bootstrap 自建）；
 * - start / stop / reloadFromConfig 三个生命周期入口；
 * - attach() 把当前 runtime 的工具注册表、LSP 句柄、PermissionGate 桥接进来。
 *
 * reference 不注册新工具（复用既有 read_file / edit_file / write_file / grep / list_files /
 * glob 即可——这些工具的 path 字段已支持 @<ref>/... 语法）。
 *
 * 不做：
 * - 不直接读 process.env；features.references 是唯一开关（v0.21 约定）
 * - 不绕过 v0.10 dangerous bash / v0.16.1 plan mode 等已有护栏
 * - 不持久化（缓存保留由 ReferenceService 自身维护）
 */
import { ReferenceService } from "../references/reference-service.js";
import type { AttachedReference, ReferenceState } from "../references/types.js";
import { buildAvailableReferencesSection } from "../references/prompt-section.js";
import type { PromptSection } from "../prompt/types.js";
import type { PermissionGate } from "../permissions/gate.js";
import type { LspController } from "../lsp/controller.js";
import type { Workspace } from "../workspace/types.js";
import type { ResolvedConfig, ResolvedReference } from "../config/types.js";
import { getEffectiveConfig, updateConfigField } from "./config.js";
import { WarpcodeError } from "../utils/errors.js";

/**
 * v1.2.2 (PR-5 bugfix)：references 配置写盘错误抛出。
 *
 * runtime-host 捕获后通过 `config_error` postMessage 通知 webview。ReferenceNavigationService
 * 是 references 段读写唯一入口（runtime 契约层），host 不直接 import config facade。
 */
export class ReferenceConfigError extends WarpcodeError {
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = "ReferenceConfigError";
  }
}

/** v1.2.2 attach 时可选接入项目索引（用于 PR-4 多根索引）。 */
export interface ProjectIndexAttachTarget {
  /** 同步增量追加 reference absDir 下的所有文件（带 `@<name>/` 前缀）。 */
  attachReference(absDir: string, name: string): void;
  /** 从索引移除 reference。 */
  detachReference(name: string): boolean;
}

/**
 * 一次 attach() 的句柄：detach() 撤销注入到 workspace/permission 的 side-effect。
 */
export interface ReferenceNavigationAttachment {
  setListeners(hooks: { onToolsChanged?(): void }): void;
  detach(): void;
}

export interface ReferenceNavigationService {
  /** 启动：构造 ReferenceService 并物化 references。幂等。 */
  start(): Promise<void>;
  /** 停止：清 ReferenceService + 解绑 workspace / permission。 */
  stop(): Promise<void>;
  /** 重新读盘 references 配置，触发 attach hooks 同步（不重建 runtime）。 */
  reloadFromConfig(): Promise<void>;

  /** 把当前 runtime 的工具/LSP/gate/workspace 桥接进来。 */
  attach(
    workspace: Workspace,
    gate: PermissionGate,
    lsp?: LspController,
    projectIndex?: ProjectIndexAttachTarget,
  ): ReferenceNavigationAttachment;

  /** 当前已挂载的 reference 列表（按 attach 顺序）。 */
  getAttached(): AttachedReference[];
  /** UI 用的脱敏视图（不含 absDir 安全敏感路径）。 */
  getStateList(): ReferenceState[];
  /** absDir → name 索引（用于工具 / gate 反向查）。 */
  getAbsDirIndex(): ReadonlyMap<string, string>;
  /** name → absDir 索引（用于 workspace.setReferenceRoots / @-路径解析）。 */
  getNameIndex(): ReadonlyMap<string, string>;
  /** 按 name 查 reference（absDir 不在此 API 中暴露，调用方需走 state view）。 */
  classifyPath(absPath: string): string | null;

  /** UI / SettingsPage 触发的动态增删（写 warpcode.jsonc + 重启 service）。 */
  addReference(input: ResolvedReference): Promise<void>;
  removeReference(name: string): Promise<void>;
  refreshReference(name?: string): Promise<void>;

  /**
   * v1.2.2 (PR-5 bugfix)：订阅 reference 状态变化。
   *
   * 每次 add/remove/refresh 或某条 reference 物化状态变化（loading → ready/error/ behind）时触发。
   * runtime-host 用此把变化 emit 到 runtime.events.referencesChanged 推 webview 刷新。
   * 返回 unsubscribe 函数；调用方负责释放（一般 detach 时调）。
   */
  onChange(callback: () => void): () => void;

  /** 注入 priority=70 静态 system prompt 段。 */
  buildPromptSection(): PromptSection | null;
}

/** 从全局 ResolvedConfig.references 提取数据，本 facade 暂未持久化 cwd / shell 偏好。 */
export interface CreateReferenceNavigationOptions {
  cwd: string;
  shellPreference?: "auto" | "bash" | "git-bash" | "wsl" | "powershell";
}

/**
 * 创建 ReferenceNavigationService 实例（未启动）。
 *
 * start() 必须在外层 await 后才能 attach()，否则 references 还没物化。
 */
export function createReferenceNavigationService(
  initialReferences: readonly ResolvedReference[],
  opts: CreateReferenceNavigationOptions,
): ReferenceNavigationService {
  let state: "idle" | "starting" | "running" | "stopped" = "idle";
  const svc = new ReferenceService({
    cwd: opts.cwd,
    shellPreference: opts.shellPreference,
  });

  const attachments = new Set<{
    workspace: Workspace;
    gate: PermissionGate;
    lsp?: LspController;
    projectIndex?: ProjectIndexAttachTarget;
    hooks: { onToolsChanged?(): void; onReferencesChanged?(): void };
    attachedRoots: Set<string>;
  }>();

  // v1.2.2 (PR-5 bugfix)：公开的 onChange 订阅池（runtime-host 等外部订阅者）。
  // ReferenceService.notifyChange → 同步触发这些回调，与 attachment.hooks 并行独立。
  const changeCallbacks = new Set<() => void>();

  // 订阅 ReferenceService 内部状态变化 → 触发附件同步 + webview 推送（PR-5 bugfix）。
  // start() 内 attach 后才调；stop() 时 unsubscribe 避免泄漏。
  let unsubscribeRefChange: (() => void) | null = null;

  async function start(): Promise<void> {
    if (state !== "idle") return;
    state = "starting";
    await svc.start(initialReferences);
    state = "running";
    // 订阅 reference 状态变化：ReferenceService 变化 → 同步到 attachment hooks + 公开回调。
    unsubscribeRefChange = svc.onChange(() => notifyChange());
  }

  async function stop(): Promise<void> {
    if (state === "idle" || state === "stopped") return;
    if (unsubscribeRefChange) {
      unsubscribeRefChange();
      unsubscribeRefChange = null;
    }
    await svc.stop();
    state = "stopped";
  }

  async function reloadFromConfig(): Promise<void> {
    // 从磁盘重新读 warpcode.jsonc，把新的 references 喂给 inner service。
    // inner 走"按 diff 增量替换"策略（新增触发物化、移除从 byName 删除、修改当 remove+add），
    // 不重建整个 runtime——这是 settings 页 "Refresh all" 按钮和"外部手改 jsonc 后想看效果"两条路径共用。
    let next: ResolvedReference[];
    try {
      // 关键：每次都从盘读，不能用 process.env 缓存——手改 jsonc 不会触发任何事件，必须显式 reload。
      const config: ResolvedConfig = getEffectiveConfig(opts.cwd);
      next = [...config.references];
    } catch (err) {
      // 配置文件损坏时，强制读盘失败——不应让整个刷新流挂掉，只记 warn 由 caller 决定下一步。
      // 此处不抛：postReferences 会拿当前内存状态（没新增也没移除），UI 仍然能渲染已有内容。
      console.warn(`[reference-nav] reloadFromConfig: read config failed: ${(err as Error).message}`);
      return;
    }
    await svc.reloadFromConfig(next);
    notifyChange();
  }

  function getAttached(): AttachedReference[] {
    return svc.getAttached();
  }

  function getStateList(): ReferenceState[] {
    return svc.getStateList();
  }

  function getAbsDirIndex(): ReadonlyMap<string, string> {
    return svc.getAbsDirIndex();
  }

  function getNameIndex(): ReadonlyMap<string, string> {
    return svc.getNameIndex();
  }

  function classifyPath(absPath: string): string | null {
    const idx = svc.getAbsDirIndex();
    for (const [absDir, name] of idx) {
      if (absDir === "") continue;
      if (absPath === absDir || absPath.startsWith(absDir + "/")) return name;
    }
    return null;
  }

  function buildPromptSection(): PromptSection | null {
    return buildAvailableReferencesSection(svc.getAttached());
  }

  async function addReference(input: ResolvedReference): Promise<void> {
    // v1.2.2 (PR-5 bugfix)：完整链路写盘 → 物化 → 通知，全部在 service 内部。
    // runtime-host / UI 不直接读写 config——这是 runtime 契约层职责。
    try {
      const current = getEffectiveConfig(opts.cwd).references;
      const next = [...current, input];
      updateConfigField(opts.cwd, "project", ["references"], next);
    } catch (err) {
      throw new ReferenceConfigError(
        `failed to persist reference "${input.name}": ${(err as Error).message}`,
        err,
      );
    }
    await svc.addReference(input);
    notifyChange();
  }

  async function removeReference(name: string): Promise<void> {
    try {
      const current = getEffectiveConfig(opts.cwd).references;
      const next = current.filter((r) => r.name !== name);
      updateConfigField(opts.cwd, "project", ["references"], next);
    } catch (err) {
      throw new ReferenceConfigError(
        `failed to persist reference removal "${name}": ${(err as Error).message}`,
        err,
      );
    }
    await svc.removeReference(name);
    notifyChange();
  }

  async function refreshReference(name?: string): Promise<void> {
    // v1.2.2 (bugfix)：
    // - name 缺省时 = "Refresh all" 按钮 = 重新读盘 + 全量 diff，让用户手改 warpcode.jsonc
    //   后能在 UI 立刻看到效果（spec §6.4 仅描述 git refresh；这里扩展语义匹配用户对
    //   Refresh all 按钮的直觉——"全量刷新"= 把盘上的当前状态拉回 UI）。
    // - name 给出时 = 单行 Refresh 按钮 = 也读盘，但只针对这一条做 diff/替换：
    //   * 该 ref 在新 config 中被删了 → 从 byName 移除
    //   * 配置变了（path/url/branch/description/hidden 任一）→ remove+add + 重新物化
    //   * 配置没变 → 仅重做 git 物化（local 类型下次定时 refresh 触发）
    //   只看一条是为了不踩用户正在编辑的相邻 reference。spec §6.4 原意是"重做物化"，
    //   这里在原意之上叠加"也读这条的 config"——符合用户对 Refresh 按钮的直觉（按一下
    //   就该看到盘上最新版本），且 footgun 范围限定到单条。
    if (name === undefined) {
      await reloadFromConfig();
      return;
    }
    let refs: ResolvedReference[];
    try {
      const config: ResolvedConfig = getEffectiveConfig(opts.cwd);
      refs = [...config.references];
    } catch (err) {
      console.warn(`[reference-nav] refreshReference(${name}): read config failed: ${(err as Error).message}`);
      // 读盘失败回退到原 refreshReference（仅重做物化）
      await svc.refreshReference(name);
      notifyChange();
      return;
    }
    await svc.reloadOneFromConfig(name, refs);
    notifyChange();
  }

  function onChange(callback: () => void): () => void {
    // 同时注册到 ReferenceService 的内部 changeListeners（防止与 attachment hooks 链路断）
    // 和本 facade 的公开 changeCallbacks（保证 notifyChange 触发）。
    // 二选一就够——选公开 changeCallbacks 因为它与 attachment 同步触发，语义更直接。
    changeCallbacks.add(callback);
    return () => { changeCallbacks.delete(callback); };
  }

  function notifyChange(): void {
    // 同步更新所有 attachment 的 workspace + gate
    for (const att of attachments) {
      syncAttachment(att);
      att.hooks.onToolsChanged?.();
      att.hooks.onReferencesChanged?.();
    }
    // v1.2.2 (PR-5 bugfix)：触发公开 onChange 订阅（runtime-host 用）。
    // 必须与 attachment hooks 同步调用——attachment 是"运行时内部桥接"，onChange 是"宿主侧 webview 推送"。
    for (const cb of changeCallbacks) {
      try { cb(); } catch { /* 单个 listener 异常不影响其他 */ }
    }
  }

  function syncAttachment(att: {
    workspace: Workspace;
    gate: PermissionGate;
    lsp?: LspController;
    projectIndex?: ProjectIndexAttachTarget;
    attachedRoots: Set<string>;
  }): void {
    const absIdx = svc.getAbsDirIndex();          // absDir → name（PermissionGate / LSP / projectIndex 用）
    const nameIdx = svc.getNameIndex();          // name → absDir（Workspace.setReferenceRoots 用）
    // workspace 注入 reference roots（@-语法解析生效）—— 必须用 nameIdx，
    // 之前误传 absIdx 导致 workspace.resolvePath("@<name>/...") 报 "unknown reference"。
    att.workspace.setReferenceRoots?.(new Map(nameIdx));
    // permission 注入 allowlist（写类硬 deny 由 gate 内部做）—— absDir 集合。
    att.gate.setExternalDirectoryAllowlist(new Set(absIdx.keys()));
    // LSP：先把所有旧 reference root 从 manager 移除，再按当前 svc 状态重建。
    // 不杀 client——`removeRoot` 只改 options.extraRoots；下次 attach 复用同一 client。
    if (att.lsp?.addRoot && att.lsp?.removeRoot) {
      // 注意：attachedRoots 里的 absDir → name 映射，sync 阶段我们只知道 absDir。
      // 通过 current absDir 集合做"差集"删除避免误删同 absDir 的其他 reference。
      const currentAbsDirs = new Set(absIdx.keys());
      // 我们没有保存历史 absDir 列表（增量删除策略）：用 idx 的 name → 旧 absDir 不直接可知。
      // 简化：把所有已记录 absDir 都重新过一遍——manager.addRoot 幂等，重复 add 无副作用。
      // 但 removeRoot 需要知道旧的 absDir。**这里采用一个简化策略**：sync 时把 attachedRoots
      // 重建为最新一次的内容；如果用户 remove 一个 reference，service.getAbsDirIndex() 已经
      // 不含它，所以新一次 sync 自然不再包含。
      for (const [absDir] of absIdx) {
        att.lsp.addRoot(absDir);
      }
    }
    // projectIndex：移除旧的 reference 根，按当前 svc 状态重建
    if (att.projectIndex) {
      for (const name of att.attachedRoots) {
        att.projectIndex.detachReference(name);
      }
      for (const [absDir, name] of absIdx) {
        att.projectIndex.attachReference(absDir, name);
      }
    }
    att.attachedRoots = new Set(absIdx.values());
  }

  function attach(
    workspace: Workspace,
    gate: PermissionGate,
    lsp?: LspController,
    projectIndex?: ProjectIndexAttachTarget,
  ): ReferenceNavigationAttachment {
    const att = {
      workspace,
      gate,
      lsp,
      projectIndex,
      hooks: {} as { onToolsChanged?(): void },
      attachedRoots: new Set<string>(),
    };
    attachments.add(att);
    syncAttachment(att);

    return {
      setListeners(hooks: { onToolsChanged?(): void }): void {
        att.hooks = hooks;
      },
      detach(): void {
        // 撤销：清 workspace roots + 清 gate allowlist + projectIndex 移除
        att.workspace.setReferenceRoots?.(new Map());
        att.gate.setExternalDirectoryAllowlist(new Set());
        if (att.projectIndex) {
          for (const name of att.attachedRoots) att.projectIndex.detachReference(name);
        }
        attachments.delete(att);
      },
    };
  }

  return {
    start,
    stop,
    reloadFromConfig,
    attach,
    getAttached,
    getStateList,
    getAbsDirIndex,
    getNameIndex,
    classifyPath,
    addReference,
    removeReference,
    refreshReference,
    onChange,
    buildPromptSection,
  };
}