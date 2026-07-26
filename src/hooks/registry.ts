import { HOOK_EVENTS } from "./types.js";
import type {
  Hook,
  HookEvent,
  HookMatcher,
  HooksConfig,
  RegisteredHook,
} from "./types.js";

/**
 * Hook 注册表：负责保存 Hook，并按生命周期事件和工具名查找匹配项。
 *
 * 注册表只管理“有哪些 Hook、哪些 Hook 匹配”，不执行命令，也不做权限或信任决策：
 *
 * - `HookExecutor` 执行这里返回的条目；
 * - `AgentRuntime` 决定何时执行，以及项目 Hook 是否已被用户信任；
 * - `loadHooksConfig()` 在进入注册表前完成严格配置校验。
 *
 * 两类来源分开存储：
 *
 * - project：来自 `.loopforge/hooks.json`，可能执行仓库提供的命令，需要信任门；
 * - runtime：由 LoopForge 代码注册的 callback，不属于项目命令配置。
 */
export class HookRegistry {
  /** 项目配置中的 Hook，执行顺序与 hooks.json 中的声明顺序一致。 */
  private readonly projectHooks = new Map<HookEvent, RegisteredHook[]>();
  /** 当前进程由代码注册的 callback Hook。 */
  private readonly runtimeHooks = new Map<HookEvent, RegisteredHook[]>();

  /**
   * 用一份完整配置替换当前 project Hook。
   *
   * 配置是启动时快照，不做增量合并或热加载。先清空旧值可以保证未来显式重载时，
   * 已从配置中删除的 Hook 不会残留。runtime Hook 生命周期独立，因此不受影响。
   */
  loadFromConfig(config: HooksConfig): void {
    this.projectHooks.clear();
    if (!config.hooks) return;

    /**
     * 按 HOOK_EVENTS 的稳定顺序遍历，保证 listAll() 和调试输出可预测。
     * 同一事件内继续保持 matcher 和 command 在配置文件中的原始顺序。
     */
    for (const event of HOOK_EVENTS) {
      const matchers = config.hooks[event] ?? [];
      for (const matcher of matchers) {
        this.registerMatcher(event, matcher);
      }
    }
  }

  /**
   * 注册进程内 Hook。
   *
   * v0.14 不提供用户可调用的动态注册命令；该入口主要供内置能力和测试使用。
   * `match` 沿用项目 Hook 的工具名匹配语义。
   */
  register(event: HookEvent, hook: Hook, match?: string): void {
    const existing = this.runtimeHooks.get(event) ?? [];
    existing.push({ hook, match, source: "runtime" });
    this.runtimeHooks.set(event, existing);
  }

  /**
   * 查找一次生命周期事件应执行的 Hook。
   *
   * project Hook 排在 runtime Hook 前；各自内部保持注册顺序。这里不按 matcher 的
   * “具体程度”重新排序，因为配置顺序就是用户声明的执行顺序。
   *
   * 非工具事件不传 `toolName`，该事件下的所有 Hook 都匹配。工具事件传入真实工具名，
   * 再通过 `matches()` 应用精确、pipe 或正则匹配。
   */
  match(event: HookEvent, toolName?: string): RegisteredHook[] {
    const hooks = [
      ...(this.projectHooks.get(event) ?? []),
      ...(this.runtimeHooks.get(event) ?? []),
    ];

    return hooks.filter((entry) => matches(entry.match, toolName));
  }

  /** 是否存在任何来源的 Hook，主要用于测试和运行时快速判断。 */
  hasAny(): boolean {
    return HOOK_EVENTS.some(
      (event) =>
        (this.projectHooks.get(event)?.length ?? 0) > 0 ||
        (this.runtimeHooks.get(event)?.length ?? 0) > 0,
    );
  }

  /**
   * 列出所有项目命令 Hook，供 AgentRuntime 构造信任提示。
   *
   * runtime callback 是程序自身代码，不是仓库配置的隐藏命令，因此不出现在信任摘要中。
   * 返回的是新对象，调用方不能借此修改注册表内部状态。
   */
  listAll(): Array<{ event: HookEvent; command: string; match?: string }> {
    const result: Array<{ event: HookEvent; command: string; match?: string }> = [];
    for (const event of HOOK_EVENTS) {
      for (const entry of this.projectHooks.get(event) ?? []) {
        if (entry.hook.type !== "command") continue;
        result.push({
          event,
          command: entry.hook.command,
          ...(entry.match !== undefined ? { match: entry.match } : {}),
        });
      }
    }
    return result;
  }

  /**
   * 返回本次生命周期边界真正匹配的项目命令 Hook，供 Runtime 做按需信任判断。
   *
   * 这里复用 `match()` 的同一套 matcher 语义，避免信任摘要与随后实际执行的命令不一致。
   * runtime callback 是程序自身代码，不需要项目 Hook 信任，因此不会出现在结果中。
   */
  listMatchingProjectHooks(
    event: HookEvent,
    toolName?: string,
  ): Array<{ event: HookEvent; command: string; match?: string }> {
    const result: Array<{ event: HookEvent; command: string; match?: string }> = [];
    for (const entry of this.match(event, toolName)) {
      if (entry.source !== "project" || entry.hook.type !== "command") continue;
      result.push({
        event,
        command: entry.hook.command,
        ...(entry.match !== undefined ? { match: entry.match } : {}),
      });
    }
    return result;
  }

  /** 项目 Hook 是否非空；用于诊断配置是否包含仓库命令。 */
  hasProjectHooks(): boolean {
    return HOOK_EVENTS.some((event) => (this.projectHooks.get(event)?.length ?? 0) > 0);
  }

  /**
   * 把一个 matcher 分组展开为可执行条目。
   *
   * matcher 属于分组而不是单个 command；展开时把同一个 match 附到每条内部记录上，
   * 既避免修改 CommandHookConfig，也方便执行日志记录“为什么该 Hook 被匹配”。
   */
  private registerMatcher(event: HookEvent, matcher: HookMatcher): void {
    const existing = this.projectHooks.get(event) ?? [];
    for (const hook of matcher.hooks) {
      existing.push({
        hook,
        match: matcher.match,
        source: "project",
      });
    }
    this.projectHooks.set(event, existing);
  }
}

/**
 * 判断 matcher 是否命中当前工具。
 *
 * - 非工具事件没有 toolName：事件下所有 Hook 都执行；
 * - 空 matcher：匹配所有工具；
 * - 含 `|`：按多个精确工具名匹配；
 * - 同时以 `^` 开头、`$` 结尾：按锚定正则匹配；
 * - 其他值：单个精确工具名。
 *
 * 正则已经在配置加载阶段编译校验；runtime callback 的 matcher 由内部代码负责正确性。
 */
function matches(pattern: string | undefined, toolName: string | undefined): boolean {
  if (toolName === undefined) return true;
  if (!pattern) return true;

  if (pattern.includes("|")) {
    return pattern.split("|").some((part) => part.trim() === toolName);
  }
  if (pattern.startsWith("^") && pattern.endsWith("$")) {
    return new RegExp(pattern).test(toolName);
  }
  return pattern === toolName;
}
