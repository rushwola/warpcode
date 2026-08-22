/**
 * ReferenceService（v1.2.2）。
 *
 * 长生命周期服务：
 * - start() 启动时按 ResolvedReference 列表物化（Promise.allSettled 并发，单失败不阻塞）
 * - refreshReference() 立即跑一次 fetch + reset；refresh 定时器每 5 分钟跑一次
 * - 失败退避：单 ref 连续失败 N 次后，下次重试推迟到 1h 后（防止反复打挂的网络错误拖慢 turn）
 * - 关 features.references 不动 ~/.warpcode/repos/ 缓存（验收硬指标）
 *
 * 不暴露 spawn 细节——只暴露 AttachedReference[] 给上层。ShellProvider 参数保留以便未来
 * 跨平台 git-bash/wsl 支持，但 PR-2 不实际使用（POSIX git 走默认 PATH）。
 */
import path from "node:path";

import type { ResolvedReference } from "../config/types.js";
import { getShellProvider } from "../shell/shell-provider-factory.js";
import type { ShellProvider } from "../shell/shell-provider.js";

import { buildAuthEnv } from "./git-auth.js";
import { cachePathFor, commitsBehind, materializeGitRef, parseRepositorySpec } from "./git-materialize.js";
import type { AttachedReference, ParsedGitOrigin, ReferenceState } from "./types.js";
import { initAttachedFromResolved } from "./types.js";

/** 退避配置（PR-2 默认值；可被 features.runtime 覆盖但本期不接）。 */
const REFRESH_INTERVAL_MS = 5 * 60 * 1000; // 5 分钟
const FAIL_RETRY_BASE_MS = 30 * 1000; // 30 秒
const FAIL_RETRY_CAP_MS = 60 * 60 * 1000; // 1 小时
const FAIL_RETRY_THRESHOLD = 3; // 连续 3 次失败后进入退避
const MATERIALIZE_TIMEOUT_MS = 5 * 60 * 1000; // 5 分钟 clone/fetch 上限

/**
 * ReferenceService 状态。
 *
 * 状态机：start() → running → stop() → stopped。
 * reloadFromConfig() 在 running 状态下增量替换 refs（add 触发物化；remove 触发清理）。
 */
export interface ReferenceServiceOptions {
  cwd: string;
  shellPreference?: "auto" | "bash" | "git-bash" | "wsl" | "powershell";
}

export class ReferenceService {
  private readonly cwd: string;
  private readonly shell: ShellProvider;
  private readonly byName = new Map<string, AttachedReference>();
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private failedAttempts = new Map<string, { count: number; nextRetry: number }>();
  private state: "idle" | "starting" | "running" | "stopped" = "idle";
  /**
   * v1.2.2 (PR-5 bug fix)：状态变化通知。
   *
   * ReferenceService 内部状态变化（add/remove/refresh/materialize 完成）通过此回调
   * 通知上层 ReferenceNavigationService，再由后者 emit `referencesChanged` 事件给
   * runtime-host 推 webview 刷新。订阅 onChange 返回 unsubscribe 函数。
   */
  private readonly changeListeners = new Set<() => void>();

  /**
   * 订阅状态变化。callback 在 addReference / removeReference / refreshX / materialize
   * 完成时同步触发；不传 AbortSignal，简单 Set 持有引用，调用方负责 unsubscribe。
   */
  onChange(callback: () => void): () => void {
    this.changeListeners.add(callback);
    return () => {
      this.changeListeners.delete(callback);
    };
  }

  /** 触发所有 change listener（私有：内部状态变化时调）。 */
  private notifyChange(): void {
    for (const cb of this.changeListeners) {
      try {
        cb();
      } catch {
        // listener 内部异常不应阻塞其他 listener
      }
    }
  }

  constructor(opts: ReferenceServiceOptions) {
    this.cwd = opts.cwd;
    this.shell = getShellProvider(opts.shellPreference ?? "auto");
  }

  /**
   * 启动服务：物化所有 reference，启动 refresh 定时器。
   *
   * 幂等：重复调用只生效一次。
   */
  async start(refs: readonly ResolvedReference[]): Promise<void> {
    if (this.state !== "idle") return;
    this.state = "starting";

    // 初始化 attached（status=loading）
    for (const ref of refs) {
      const attached = initAttachedFromResolved(
        ref,
        this.cwd,
        cachePathFor,
        parseRepositorySpec,
      );
      this.byName.set(ref.name, attached);
    }

    this.state = "running";

    // 并发物化（单失败不阻塞）
    await Promise.allSettled([...this.byName.values()].map((ref) => this.materializeOne(ref)));

    // 启动 refresh 定时器
    if (this.refreshTimer === null) {
      this.refreshTimer = setInterval(() => {
        void this.refreshAll().catch((err) => {
          console.warn(`[references] refresh loop error: ${(err as Error).message}`);
        });
      }, REFRESH_INTERVAL_MS);
      // unref：不让 refresh 阻止 Node 进程退出
      this.refreshTimer.unref?.();
    }
  }

  /**
   * 停止服务：清定时器、清理 attached 表。
   *
   * **不**清理 ~/.warpcode/repos/ 缓存（验收硬指标）。
   */
  async stop(): Promise<void> {
    if (this.refreshTimer !== null) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
    this.byName.clear();
    this.failedAttempts.clear();
    this.state = "stopped";
  }

  /**
   * 重新读 references 配置，按 diff 启停。
   *
   * - 新增：触发物化
   * - 移除：从 byName 删除（缓存保留）
   * - 修改（url/branch/path 变）：当作先 remove 后 add
   *
   * 本期不实现单条 in-place update（避免 git pull 远程 + URL 变同时进行造成竞态）；
   * 直接走"add 后 remove 旧"的策略，缓存保留由 cachePath 一致性保证。
   */
  async reloadFromConfig(refs: readonly ResolvedReference[]): Promise<void> {
    if (this.state !== "running") return;

    const incoming = new Map(refs.map((r) => [r.name, r]));

    // remove 不在 incoming 的
    for (const name of [...this.byName.keys()]) {
      if (!incoming.has(name)) this.byName.delete(name);
    }

    // add / replace
    for (const [name, ref] of incoming) {
      const existing = this.byName.get(name);
      if (existing) {
        // 检查是否变化（URL/branch/path 不同 → replace）
        if (this.isSameConfig(existing, ref)) continue;
        this.byName.delete(name);
      }
      const attached = initAttachedFromResolved(ref, this.cwd, cachePathFor, parseRepositorySpec);
      this.byName.set(name, attached);
      void this.materializeOne(attached);
    }
  }

  /**
   * 单条 reference 重新读盘（行级 Refresh 按钮用）。
   *
   * 跟 reloadFromConfig 全量不同——只看一条，不动 byName 里其他条目，避免误把
   * 用户在 jsonc 里同步编辑的相邻 reference 拉进内存。如果该 ref 在新 config 里被删了，
   * 把它从 byName 移除（缓存保留）。如果配置没变，仍然走原 refreshReference 的物化。
   */
  async reloadOneFromConfig(name: string, refs: readonly ResolvedReference[]): Promise<void> {
    if (this.state !== "running") return;

    const incoming = refs.find((r) => r.name === name);
    const existing = this.byName.get(name);

    // 早 return 路径：无 incoming 且内存也空 → 没活儿可干
    if (!incoming && !existing) return;
    // 早 return 路径：从 jsonc 删了 → 从 byName 清掉（缓存由 cachePath 保留）
    if (!incoming) {
      this.byName.delete(name);
      this.failedAttempts.delete(name);
      return;
    }
    // 此后 incoming 必有值。配置没变 → 仅重做物化（git fetch + reset）
    if (existing && this.isSameConfig(existing, incoming)) {
      if (existing.type === "git") await this.materializeOne(existing, /* forceRefresh */ true);
      // local 类型 fs.statSync 没有 forceRefresh 概念，refreshAll 路径也会跳过；
      // 这里只对 git 重做。local 即便不重做，下一次定时 refresh 也会触发。
      return;
    }
    // 配置变了（path/url/branch/description/hidden 任一不同）：先 remove 再 add
    if (existing) this.byName.delete(name);
    const attached = initAttachedFromResolved(incoming, this.cwd, cachePathFor, parseRepositorySpec);
    this.byName.set(name, attached);
    await this.materializeOne(attached);
  }

  /** 列出已挂载的 reference（顺序：按插入顺序，即 references 数组声明顺序）。 */
  getAttached(): AttachedReference[] {
    return [...this.byName.values()];
  }

  /** 暴露给 PermissionGate.classifyPath 用：absDir → name（含 containment 检查）。 */
  getAbsDirIndex(): ReadonlyMap<string, string> {
    const idx = new Map<string, string>();
    for (const ref of this.byName.values()) {
      if (ref.absDir !== "" && ref.status !== (typeof ref.status === "object" && ref.status.kind === "error" ? ref.status : "")) {
        idx.set(ref.absDir, ref.name);
      }
    }
    return idx;
  }

  /**
   * 暴露给 Workspace.setReferenceRoots 用：name → absDir。
   *
   * 跟 getAbsDirIndex 方向相反——workspace 需要按 name 反查 absDir 来解析 `@<name>/...` 路径，
   * 而 PermissionGate 需要按 absDir 反查 name 来做 containment 检查。两个方向不能混用，
   * 否则工具 resolveSafeReferencePath 会"unknown reference"，UI 看起来 reference 没挂上。
   */
  getNameIndex(): ReadonlyMap<string, string> {
    const idx = new Map<string, string>();
    for (const ref of this.byName.values()) {
      if (ref.absDir !== "" && ref.status !== (typeof ref.status === "object" && ref.status.kind === "error" ? ref.status : "")) {
        idx.set(ref.name, ref.absDir);
      }
    }
    return idx;
  }

  /** 暴露给 UI / runtime 的脱敏视图。 */
  getStateList(): ReferenceState[] {
    return [...this.byName.values()].map((ref) => this.toState(ref));
  }

  /** 立即刷新单个 reference（fetch + reset）；不通过退避定时器。 */
  async refreshReference(name?: string): Promise<void> {
    if (name !== undefined) {
      const ref = this.byName.get(name);
      if (ref && ref.type === "git") await this.materializeOne(ref, /* forceRefresh */ true);
    } else {
      await this.refreshAll();
    }
    this.notifyChange();
  }

  /** UI 触发的 add/remove 接口（设置页走这里）。 */
  async addReference(ref: ResolvedReference): Promise<void> {
    if (this.byName.has(ref.name)) return; // 幂等
    const attached = initAttachedFromResolved(ref, this.cwd, cachePathFor, parseRepositorySpec);
    this.byName.set(ref.name, attached);
    await this.materializeOne(attached);
    this.notifyChange();
  }

  async removeReference(name: string): Promise<void> {
    if (!this.byName.has(name)) return;
    this.byName.delete(name);
    this.failedAttempts.delete(name);
    // **不删缓存**（验收硬指标；下次 add 复用）
    this.notifyChange();
  }

  // --- private helpers ---

  /** 物化一个 reference（私有）：更新 status 字段。 */
  private async materializeOne(ref: AttachedReference, forceRefresh = false): Promise<void> {
    // 退避检查（forceRefresh 跳过）
    if (!forceRefresh) {
      const fail = this.failedAttempts.get(ref.name);
      if (fail && Date.now() < fail.nextRetry) {
        return; // 还在退避期，跳过
      }
    }

    if (ref.type === "local") {
      // local 不做网络访问，只检查目录存在
      try {
        const fs = await import("node:fs");
        const stat = fs.statSync(ref.absDir);
        if (!stat.isDirectory()) {
          this.updateStatus(ref.name, { kind: "error", message: `path is not a directory: ${ref.absDir}` });
          return;
        }
        this.updateStatus(ref.name, "ready");
        this.failedAttempts.delete(ref.name);
      } catch (err) {
        this.updateStatus(ref.name, { kind: "error", message: (err as Error).message });
      }
      return;
    }

    // git reference
    if (!ref.origin) {
      this.updateStatus(ref.name, { kind: "error", message: "missing origin" });
      return;
    }
    const parsed = parseRepositorySpec(ref.origin.url, ref.origin.branch);
    if ("error" in parsed) {
      this.updateStatus(ref.name, { kind: "error", message: `invalid URL: ${parsed.error}` });
      return;
    }

    const authEnv = buildAuthEnv(ref.origin.url);
    const signal = AbortSignal.timeout(MATERIALIZE_TIMEOUT_MS);
    try {
      await materializeGitRef(ref.name, parsed, ref.origin.url, this.shell, authEnv, signal);
      // 物化成功 → 检查是否落后
      const behind = await commitsBehind(ref.absDir, ref.origin.branch);
      if (behind === undefined) {
        this.updateStatus(ref.name, "ready");
      } else if (behind === 0) {
        this.updateStatus(ref.name, "ready");
      } else {
        this.updateStatus(ref.name, { kind: "behind", commits: behind });
      }
      this.failedAttempts.delete(ref.name);
    } catch (err) {
      const message = (err as Error).message;
      this.updateStatus(ref.name, { kind: "error", message });
      this.recordFailure(ref.name);
    }
  }

  private updateStatus(name: string, status: AttachedReference["status"]): void {
    const ref = this.byName.get(name);
    if (!ref) return;
    if (ref.status === status) return; // 没变化不通知（避免每轮 refresh 风暴）
    ref.status = status;
    this.notifyChange();
  }

  private recordFailure(name: string): void {
    const prev = this.failedAttempts.get(name) ?? { count: 0, nextRetry: 0 };
    const count = prev.count + 1;
    const nextRetry =
      count >= FAIL_RETRY_THRESHOLD
        ? Date.now() + Math.min(FAIL_RETRY_CAP_MS, FAIL_RETRY_BASE_MS * 2 ** (count - FAIL_RETRY_THRESHOLD))
        : Date.now() + FAIL_RETRY_BASE_MS;
    this.failedAttempts.set(name, { count, nextRetry });
  }

  private async refreshAll(): Promise<void> {
    const gitRefs = [...this.byName.values()].filter((r) => r.type === "git");
    await Promise.allSettled(gitRefs.map((ref) => this.materializeOne(ref, /* forceRefresh */ true)));
  }

  /**
   * 判断 incoming 跟 existing 是不是"配置上同一份"。相同则 reloadFromConfig 直接 skip，
   * 不同则当 remove+add 走（清 byName 条目 → 新建 attached → 触发物化）。
   *
   * 必须覆盖所有用户可在 jsonc 改的字段。漏掉 description/hidden 会导致：
   * 用户手编辑 jsonc 改了描述 → refresh 后 UI 不变（diff 误判未变），
   * 必须 reload window 才能看到——这就是 bugfix 修掉的那条路径。
   */
  private isSameConfig(existing: AttachedReference, incoming: ResolvedReference): boolean {
    if (existing.type !== incoming.type) return false;
    if (existing.description !== (incoming.description ?? null)) return false;
    if (existing.hidden !== (incoming.hidden ?? false)) return false;
    if (incoming.type === "local") {
      return path.resolve(this.cwd, existing.absDir) === path.resolve(this.cwd, incoming.path);
    }
    if (existing.origin) {
      return existing.origin.url === incoming.url && existing.origin.branch === incoming.branch;
    }
    return false;
  }

  private toState(ref: AttachedReference): ReferenceState {
    const displayPath =
      ref.type === "local"
        ? ref.absDir
        : ref.absDir.replace(`${path.dirname(path.dirname(path.dirname(ref.absDir)))}/`, "~/.warpcode/repos/");
    const state: ReferenceState = {
      name: ref.name,
      type: ref.type,
      displayPath,
      description: ref.description,
      status: ref.status,
      hidden: ref.hidden,
    };
    if (ref.origin) state.origin = ref.origin;
    return state;
  }
}