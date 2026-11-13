/**
 * 内核错误层级（α1）。对齐 v1 约定（src/utils/errors.ts）：
 * 手动 this.name、无 code 字段，机读判别靠 instanceof；因果链用 ES2022 cause。
 * 消息一律中文，尽量带合法值清单帮插件作者自查。
 */

/** inject 依赖图出现环；path 是环上的服务 key 序列，首尾同名。 */
export class CycleDependencyError extends Error {
  constructor(path: string[]) {
    super(`循环依赖：${path.join(" -> ")}`);
    this.name = "CycleDependencyError";
  }
}

/** 引用了未注册的经络名；valid 列出当前全部已注册经络。 */
export class MeridianNotFoundError extends Error {
  constructor(name: string, valid: string[]) {
    super(`经络 "${name}" 不存在；已注册经络：[${valid.join(", ")}]`);
    this.name = "MeridianNotFoundError";
  }
}

/** 扎针时引用了不存在的穴道；validPoints 列出该经络全部合法穴道。 */
export class AcupointNotFoundError extends Error {
  constructor(meridian: string, point: string, validPoints: string[]) {
    super(`经络 "${meridian}" 上没有穴道 "${point}"；合法穴道：[${validPoints.join(", ")}]`);
    this.name = "AcupointNotFoundError";
  }
}

/** 严格读取未注册（或尚不可用）的脏腑 key。 */
export class ServiceNotFoundError extends Error {
  constructor(key: string) {
    super(`脏腑 "${key}" 未注册或尚不可用`);
    this.name = "ServiceNotFoundError";
  }
}

/** 洋葱链在 handler 边界检出 abort 信号时抛出，沿 await next() 链向上传播。 */
export class MeridianAbortError extends Error {
  constructor(meridian: string) {
    super(`经络 "${meridian}" 执行被 abort 信号中断`);
    this.name = "MeridianAbortError";
  }
}

/** 经络嵌套/递归超过上限；kind 区分两级嵌套（红线 3）与同名中脉递归。 */
export class NestingDepthError extends Error {
  constructor(kind: "nesting" | "recursion", depth: number) {
    super(
      kind === "nesting"
        ? `经络嵌套超过最大深度（depth=${depth}，上限 2：中脉 + 脉两级）`
        : `中脉递归超过最大次数（depth=${depth}，上限 4）`,
    );
    this.name = "NestingDepthError";
  }
}

/** 插件 setup 抛错时由 Kernel 包装重抛；原始错误挂在 cause 上。 */
export class PluginMountError extends Error {
  constructor(name: string, options?: { cause?: unknown }) {
    super(`插件 "${name}" 装载失败`, options);
    this.name = "PluginMountError";
  }
}
