/**
 * 画布草稿与已保存装配之间的差异计算（β4，纯函数零 React，node 环境可测）。
 *
 * 边界规则五 b：client 不能引用 loader 内部类型，这里维护与
 * assembly.jsonc 三段同构的本地结构副本（与 contract.ts 的副本纪律一致）。
 * 画布在本地持有完整三段草稿，保存前用本函数算出新增/移除的接线与经络，
 * 底部 diff 条据此展示"将改变什么"，让整体替换对用户可见、可预期。
 */

/** 配置态经络声明（结构副本，真身是 loader/manifest.ts 的 MeridianDeclaration）。 */
export interface CanvasMeridian {
  name: string;
  slots: string[];
}

/** 接线记录判别联合（结构副本，真身是 loader/manifest.ts 的 AssemblyBinding）。 */
export type CanvasBinding =
  | {
      type: "needle";
      plugin: string;
      export: string;
      meridian: string;
      point: string;
      kind: "observe" | "wrap" | "short-circuit" | "insert";
    }
  | { type: "segment"; plugin: string; export: string; meridian: string; slot: string }
  | { type: "service"; plugin: string; export: string; key: string };

/** 画布草稿模型：与 assembly.jsonc 三段同构，本地脏标记由调用方维护。 */
export interface CanvasDraft {
  plugins: Array<{ ref: string; enabled?: boolean }>;
  meridians: CanvasMeridian[];
  bindings: CanvasBinding[];
}

export interface BindingDiff {
  addedBindings: CanvasBinding[];
  removedBindings: CanvasBinding[];
  addedMeridians: CanvasMeridian[];
  removedMeridians: CanvasMeridian[];
  /** 有任何差异即脏，决定保存按钮是否可用。 */
  dirty: boolean;
}

/** 稳定序列化：数组顺序敏感（binding 顺序即洋葱挂载序），用 JSON 串做集合键。 */
function keyOf(value: unknown): string {
  return JSON.stringify(value);
}

export function computeBindingDiff(saved: CanvasDraft, draft: CanvasDraft): BindingDiff {
  const savedBindingKeys = new Set(saved.bindings.map(keyOf));
  const draftBindingKeys = new Set(draft.bindings.map(keyOf));
  const addedBindings = draft.bindings.filter((b) => !savedBindingKeys.has(keyOf(b)));
  const removedBindings = saved.bindings.filter((b) => !draftBindingKeys.has(keyOf(b)));

  const savedMeridianKeys = new Set(saved.meridians.map(keyOf));
  const draftMeridianKeys = new Set(draft.meridians.map(keyOf));
  const addedMeridians = draft.meridians.filter((m) => !savedMeridianKeys.has(keyOf(m)));
  const removedMeridians = saved.meridians.filter((m) => !draftMeridianKeys.has(keyOf(m)));

  return {
    addedBindings,
    removedBindings,
    addedMeridians,
    removedMeridians,
    dirty:
      addedBindings.length > 0 ||
      removedBindings.length > 0 ||
      addedMeridians.length > 0 ||
      removedMeridians.length > 0,
  };
}
