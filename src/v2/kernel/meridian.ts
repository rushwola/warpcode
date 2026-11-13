import { AcupointNotFoundError, MeridianAbortError, MeridianNotFoundError, NestingDepthError } from "./errors.js";
import { DEPTH_SAVE_STACK, MERIDIAN_DEPTH, MERIDIAN_RECURSION, ROOT_MERIDIAN } from "./types.js";
import type { Disposer, NeedleHandler, NeedleKind, Qi, SegmentHandler } from "./types.js";
import type { RegistryHooks } from "./service-registry.js";

/** 嵌套上限：中脉 + 脉两级（jingluo 红线 3）。 */
export const MAX_MERIDIAN_DEPTH = 2;
/** 同名中脉递归上限：子 agent 是新中脉实例，防失控递归。 */
export const MAX_RECURSION_DEPTH = 4;

/** 一根针的注册记录。 */
export interface Needle {
  kind: NeedleKind;
  handler: NeedleHandler;
  ownerPlugin: string;
}

/**
 * 一条经络在注册表里的内部可变形态（刻意不 export：外部只接触 capture() 产出的
 * 不可变 MeridianSnapshot，不直接读写 def）。MeridianRegistry 用 Map<name, MeridianDef>
 * 持有全部经络；define/segment/on 等写操作改这张活表，runMeridian 前先 capture 快照，
 * 所以在飞执行永远看不到执行中途的热替换（turn 安全）。
 */
interface MeridianDef {
  /** 经络名，注册表查找键；defineMeridian 重复声明同名直接抛错（拓扑是装配期不变量）。 */
  name: string;
  /** 有序槽位拓扑，define 时固定；穴道（before:<slot>/after:<slot>）由它自动派生。 */
  slots: string[];
  /** slot → 当前段体；未绑定的槽位 capture 时跳过、不出现在链上。replaceSegment 热替换改的就是这张表。 */
  segments: Map<string, SegmentHandler>;
  /** 穴道名 → 针栈；数组顺序即注册序，也就是洋葱外层到内层的执行序，on 往栈尾 push、撤针 splice。 */
  needles: Map<string, Needle[]>;
  /** 每次写操作（绑定/替换/扎针/撤针）+1；capture 带出到快照做版本诊断，机制本身不按版本分支。 */
  version: number;
}

/** 扁平化后的链步骤；快照产出后与 def 不再共享可变结构。 */
export type ChainStep =
  | { type: "needle"; point: string; needle: Needle }
  | { type: "segment"; slot: string; handler: SegmentHandler };

/** 一条经络的装配快照。 */
export interface MeridianSnapshot {
  name: string;
  version: number;
  steps: ChainStep[];
}

/** 引擎回调：段体进入/离开事件的挂载点，由 Kernel 注入 emit。 */
export interface ComposeHooks {
  onEnter(slot: string): void;
  onLeave(slot: string): void;
}

/**
 * 经络注册表：拓扑声明、段体绑定/替换、穴道针栈。
 * 所有写操作返回 Disposer 并由插件 EffectScope 托管；读操作经 capture 产出不可变快照。
 */
export class MeridianRegistry {
  private readonly defs = new Map<string, MeridianDef>();
  private version = 0;

  constructor(private readonly hooks: RegistryHooks) {}

  /** 声明经络拓扑；重复声明同名经络直接抛错（拓扑是装配期决定的不变量）。 */
  define(name: string, slots: string[], owner: string): Disposer {
    if (this.defs.has(name)) throw new Error(`经络 "${name}" 已存在，不能重复声明`);
    const def: MeridianDef = { name, slots, segments: new Map(), needles: new Map(), version: ++this.version };
    this.defs.set(name, def);
    this.hooks.emit("meridian:defined", { name, slots });
    let called = false;
    return () => {
      if (called) return;
      called = true;
      this.defs.delete(name);
    };
  }

  /** 绑定段体；slot 必须在拓扑里，重复绑定走替换语义。 */
  segment(name: string, slot: string, impl: SegmentHandler, owner: string): Disposer {
    return this.bind(name, slot, impl, "meridian:segment:bound");
  }

  /** 显式替换段体，外围针栈不动（jingluo §4.1：整段替换、外围针保留）。 */
  replaceSegment(name: string, slot: string, impl: SegmentHandler, owner: string): Disposer {
    return this.bind(name, slot, impl, "meridian:segment:replaced");
  }

  /** segment/replaceSegment 共用实现，只差事件名；Disposer 仅在当前仍是自己时还原前任。 */
  private bind(
    name: string,
    slot: string,
    impl: SegmentHandler,
    event: "meridian:segment:bound" | "meridian:segment:replaced",
  ): Disposer {
    const def = this.defOf(name);
    this.assertSlot(def, slot);
    const previous = def.segments.get(slot);
    def.segments.set(slot, impl);
    def.version++;
    this.hooks.emit(event, { meridian: name, slot });
    let called = false;
    return () => {
      if (called) return;
      called = true;
      // 仅当当前段体仍是自己时才还原，避免误删替换者（插件卸载后旧绑定复出）。
      if (def.segments.get(slot) === impl) {
        if (previous) def.segments.set(slot, previous);
        else def.segments.delete(slot);
      }
    };
  }

  /** 在穴道扎针；穴道由拓扑自动派生，引用非法穴道报错并附合法清单。 */
  on(name: string, point: string, kind: NeedleKind, handler: NeedleHandler, owner: string): Disposer {
    const def = this.defOf(name);
    const valid = this.pointsOf(def);
    if (!valid.includes(point)) throw new AcupointNotFoundError(name, point, valid);
    const needle: Needle = { kind, handler, ownerPlugin: owner };
    const stack = def.needles.get(point) ?? [];
    stack.push(needle);
    def.needles.set(point, stack);
    def.version++;
    this.hooks.emit("meridian:needle:added", { meridian: name, point, kind, plugin: owner });
    let called = false;
    return () => {
      if (called) return;
      called = true;
      const current = def.needles.get(point);
      if (!current) return;
      const index = current.indexOf(needle);
      if (index >= 0) current.splice(index, 1);
      this.hooks.emit("meridian:needle:removed", { meridian: name, point, kind, plugin: owner });
    };
  }

  /** 抓取当前装配的扁平链快照；针栈逐点浅拷贝，段体取引用（纯函数无资源可销）。 */
  capture(name: string): MeridianSnapshot {
    const def = this.defOf(name);
    const steps: ChainStep[] = [];
    const pushNeedles = (point: string) => {
      for (const needle of [...(def.needles.get(point) ?? [])]) steps.push({ type: "needle", point, needle });
    };
    pushNeedles("before:meridian");
    for (const slot of def.slots) {
      pushNeedles(`before:${slot}`);
      const handler = def.segments.get(slot);
      if (handler) steps.push({ type: "segment", slot, handler });
      pushNeedles(`after:${slot}`);
    }
    pushNeedles("after:meridian");
    return { name, version: def.version, steps };
  }

  private defOf(name: string): MeridianDef {
    const def = this.defs.get(name);
    if (!def) throw new MeridianNotFoundError(name, [...this.defs.keys()]);
    return def;
  }

  private assertSlot(def: MeridianDef, slot: string): void {
    if (!def.slots.includes(slot)) {
      throw new Error(`经络 "${def.name}" 没有槽位 "${slot}"；合法槽位：[${def.slots.join(", ")}]`);
    }
  }

  /** 穴道派生：经络首尾各一个 + 每槽 before/after。 */
  private pointsOf(def: MeridianDef): string[] {
    return ["before:meridian", ...def.slots.flatMap((slot) => [`before:${slot}`, `after:${slot}`]), "after:meridian"];
  }
}

/**
 * 洋葱组合（Koa 模式）：把扁平 ChainStep[] 组成单入口 runner。
 * - 每个 handler 执行前做 abort 边界检查（"每两个 handler 之间"检查信号）；
 * - 每个 next 包 called 守卫，重复调用直接抛错，防针写错导致段被执行两次；
 * - short-circuit 没有特殊分支：不调 next 即短路，下游自然不执行。
 * name 仅用于构造带经络名的 MeridianAbortError。
 */
export function compose(name: string, steps: ChainStep[], hooks: ComposeHooks) {
  return function runner(qi: Qi): Promise<void> {
    const dispatch = (index: number): Promise<void> => {
      if (index >= steps.length) return Promise.resolve();
      if (qi.turn.abort.aborted) return Promise.reject(new MeridianAbortError(name));
      const step = steps[index];
      if (step.type === "segment") {
        hooks.onEnter(step.slot);
        // 段体无 next；完成后发 leave 再进入下一步。
        return Promise.resolve()
          .then(() => step.handler(qi))
          .then(() => {
            hooks.onLeave(step.slot);
            return dispatch(index + 1);
          });
      }
      let called = false;
      const next = (): Promise<void> => {
        if (called) throw new Error("next() called multiple times");
        called = true;
        return dispatch(index + 1);
      };
      return Promise.resolve().then(() => step.needle.handler(qi, next));
    };
    return dispatch(0);
  };
}

/**
 * 进入一条经络前的深度记账，返回进入后的嵌套深度。
 * 同名（与最外层经络同名）= 中脉递归新实例，递归计数 +1 且嵌套深度重置为 1；
 * 异名 = 脉嵌套，嵌套深度 +1。symbol 字段用 defineProperty 写入，可被 leaveDepth 还原。
 */
export function enterDepth(qi: Qi, name: string): number {
  const root = qi[ROOT_MERIDIAN];
  if (!root) {
    writeSymbol(qi, ROOT_MERIDIAN, name);
    writeSymbol(qi, MERIDIAN_DEPTH, 1);
    writeSymbol(qi, MERIDIAN_RECURSION, 0);
    return 1;
  }
  if (root === name) {
    const recursion = (qi[MERIDIAN_RECURSION] ?? 0) + 1;
    if (recursion > MAX_RECURSION_DEPTH) throw new NestingDepthError("recursion", recursion);
    // 递归帧把嵌套深度重置为 1；旧值压栈，leaveDepth 弹出恢复，保证父层深度不丢。
    const stack = qi[DEPTH_SAVE_STACK] ?? [];
    stack.push(qi[MERIDIAN_DEPTH] ?? 0);
    writeSymbol(qi, DEPTH_SAVE_STACK, stack);
    writeSymbol(qi, MERIDIAN_RECURSION, recursion);
    writeSymbol(qi, MERIDIAN_DEPTH, 1);
    return 1;
  }
  const depth = (qi[MERIDIAN_DEPTH] ?? 0) + 1;
  if (depth > MAX_MERIDIAN_DEPTH) throw new NestingDepthError("nesting", depth);
  writeSymbol(qi, MERIDIAN_DEPTH, depth);
  return depth;
}

/** 离开经络时对称还原；调用方应放在 finally 里，abort/报错也保证执行。 */
export function leaveDepth(qi: Qi, name: string): void {
  const root = qi[ROOT_MERIDIAN];
  if (root === name && (qi[MERIDIAN_RECURSION] ?? 0) > 0) {
    writeSymbol(qi, MERIDIAN_RECURSION, (qi[MERIDIAN_RECURSION] ?? 1) - 1);
    const stack = qi[DEPTH_SAVE_STACK] ?? [];
    const saved = stack.pop();
    if (saved !== undefined) writeSymbol(qi, MERIDIAN_DEPTH, saved);
    return;
  }
  writeSymbol(qi, MERIDIAN_DEPTH, Math.max(0, (qi[MERIDIAN_DEPTH] ?? 1) - 1));
}

/** Qi 的 symbol 字段声明为只读可选，运行时经 configurable 描述符覆写。 */
function writeSymbol(qi: Qi, key: symbol, value: number | string | number[]): void {
  Object.defineProperty(qi, key, { value, configurable: true, enumerable: false });
}
